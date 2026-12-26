# Front no Amplify

O front (`frontend/`) é publicado pelo AWS Amplify Hosting, com HTTPS e CDN, em dois apps: um no projeto da AWS do dev e outro no projeto do prod, cada um ligado ao backend do seu projeto. Os apps são criados à mão no console e não fazem parte do template SAM. O build segue o [`amplify.yml`](../amplify.yml) da raiz e para com uma mensagem em pt-BR se faltar alguma das variáveis do passo 5 ou se `VITE_USE_MOCKS` não for `false`. As stacks do backend estão no [`backend/README.md`](../backend/README.md).

| Item             | dev                                         | prod                                                                              |
| ---------------- | ------------------------------------------- | --------------------------------------------------------------------------------- |
| Projeto da AWS   | o do dev                                    | um projeto só do prod                                                             |
| Região           | us-east-2                                   | us-east-2, a mesma                                                                |
| Perfil da CLI    | `tomiyama`                                  | `tomiyama-prod`                                                                   |
| Stack do backend | `tomiyama-dev`                              | `tomiyama-prod`                                                                   |
| Branch publicada | `main`                                      | `prod`, que só anda para um commit do `main` que já subiu no backend do prod      |
| Build automático | desligado desde 2026-11-12                  | desligado sempre                                                                  |
| Publicação       | à mão, no console ou pela CLI (veja abaixo) | à mão, pela CLI, sempre com o mesmo commit que acabou de subir no backend do prod |

**Publicação manual, um desvio aprovado do documento de arquitetura.** O documento de arquitetura prevê o Amplify Hosting com "deploy automático a partir do Git". Nos dois apps, o build automático está desligado. No dev, desde 2026-11-12, por decisão do responsável, para economizar créditos. No prod, por decisão do responsável de 2026-12-18 (card #249): o front é publicado à mão, sempre com o mesmo commit que acabou de subir no backend do prod pela esteira. Assim, o front e o backend do prod ficam na mesma versão, e um front que chama uma rota nova nunca vai ao ar antes do backend.

**Por que a branch `prod`** (decisão do responsável de 2026-12-24, card #249). A documentação do Amplify Hosting (API `StartJob`) descreve o job `RELEASE` como um build da última mudança da branch, e não diz que o `commitId` do pedido escolhe outro commit. Por isso, o app do prod não publica o `main`, que pode já ter andado: ele publica a branch `prod`, que você põe no commit escolhido antes de cada publicação.

## App do dev

Antes de começar, faça o deploy da stack `tomiyama-dev` (veja [`backend/README.md`](../backend/README.md)) e anote as saídas `ApiUrl`, `UserPoolId` e `UserPoolClientId`. Elas ficam no console do CloudFormation, na stack `tomiyama-dev`, aba **Outputs**, ou saem com `aws cloudformation describe-stacks --stack-name tomiyama-dev --region us-east-2 --profile tomiyama --query "Stacks[0].Outputs"`.

Os blocos de comando desta parte são de bash: no Windows, rode-os no Git Bash; no Linux e no macOS, no `bash`. No PowerShell, a quebra de linha com `\` não funciona.

1. **Região.** No console do Amplify, escolha a região **us-east-2**, a mesma da stack `tomiyama-dev`.
2. **Repositório.** **Create new app** → **GitHub**. Na autorização do GitHub, instale o app do Amplify só no repositório `FilipeJRodrigues/tomiyama-exams` (**Only select repositories**), não em todos.
3. **Branch e monorepo.** Escolha a branch `main`, marque **My app is a monorepo** e informe a pasta `frontend`. O console cria a variável `AMPLIFY_MONOREPO_APP_ROOT=frontend`, que precisa bater com o `appRoot` do `amplify.yml`.
4. **Build.** O console detecta o `amplify.yml` da raiz; não edite os comandos lá, eles vêm do repositório. Na tela **Configurações de compilação** (console em português), o console mostra `npm run build` e `dist` detectados: não precisa mudar nada, porque vale o `amplify.yml`. Deixe desmarcadas as opções **Meu monorepo usa o backend do Amplify Gen2** e **Proteger meu site com senha**.
5. **Variáveis de ambiente.** Em **Advanced settings** (ou depois em **Hosting → Environment variables**), crie:

   | Variável                    | Valor                                     |
   | --------------------------- | ----------------------------------------- |
   | `VITE_API_URL`              | saída `ApiUrl` da stack, sem barra no fim |
   | `VITE_COGNITO_USER_POOL_ID` | saída `UserPoolId`                        |
   | `VITE_COGNITO_CLIENT_ID`    | saída `UserPoolClientId`                  |
   | `VITE_USE_MOCKS`            | `false`                                   |

   Não são segredos, mas ficam só no console: não os versione. Se mudar alguma depois, rode o build de novo (**Redeploy this version**), porque o Vite grava os valores no site durante o build.

   Com `VITE_USE_MOCKS=false` (ou sem a variável, como na CI), o build deixa fora do site todo o código simulado: o MSW, a API, o login e os dados simulados (`src/mocks/`, `auth/mockAuth`, `auth/mockConstants`) e o `mockServiceWorker.js`. Esse arquivo fica em `frontend/public/` porque o `npm run dev` o serve e o MSW o atualiza ali; o `vite.config.ts` apaga a cópia do `dist/` (`scripts/mockWorker.ts`). Use exatamente `false`: outro valor que também desliga os mocks (como `FALSE`) passa na conferência do build, mas deixa esse código no site, sem uso, e o build avisa. Um build local com `VITE_USE_MOCKS=true` mantém os mocks, para conferir o site com `npm run preview` sem a AWS.

6. **Salve e publique** (**Save and deploy**) e espere o primeiro build terminar.
7. **Rotas do React.** Em **Hosting → Rewrites and redirects**, adicione a regra abaixo para que recarregar uma página como `/alunos/123` abra o site em vez de dar 404 (todo caminho sem extensão de arquivo estático cai no `index.html`):

   | Source address                                                                                           | Target address | Type            |
   | -------------------------------------------------------------------------------------------------------- | -------------- | --------------- |
   | `</^[^.]+$\|\.(?!(css\|gif\|ico\|jpg\|js\|png\|txt\|svg\|woff\|woff2\|ttf\|map\|json\|webp)$)([^.]+$)/>` | `/index.html`  | `200 (Rewrite)` |

   No editor JSON, a mesma regra:

   ```json
   [
     {
       "source": "</^[^.]+$|\\.(?!(css|gif|ico|jpg|js|png|txt|svg|woff|woff2|ttf|map|json|webp)$)([^.]+$)/>",
       "status": "200",
       "target": "/index.html",
       "condition": null
     }
   ]
   ```

   O build gera hoje só `.html`, `.css` e `.js`; a lista cobre também os tipos que costumam entrar em `frontend/public` (ícones, imagens e fontes). Se um tipo novo de arquivo estático entrar no site, acrescente a extensão aqui, ou ele será trocado pelo `index.html`.

8. **CORS da API.** Anote o domínio do app, `https://main.<appid>.amplifyapp.com` (aparece em **Overview**), e libere-o no CORS da API pelo parâmetro `AllowedOrigin` da stack, como descrito em [`backend/README.md`, seção "CORS e Amplify"](../backend/README.md#cors-e-amplify). Sem isso, o site abre mas o login e as telas falham ao chamar a API.

### Publicar no dev

O build automático do app do dev está desligado desde 2026-11-12, por decisão do responsável, para economizar créditos: um push no `main` não publica mais o site. Publique à mão, de um destes jeitos:

- **Console:** no app do dev, na branch `main`, **Run job**, para um build novo; ou, na página de um build, **Redeploy this version** (o que o passo 5 usa depois de mudar uma variável).
- **CLI:** com o `<appid>` do app do dev (em **Overview**, ou na lista do primeiro comando abaixo), rode o segundo comando e acompanhe com o terceiro.

  ```bash
  aws amplify list-apps --region us-east-2 --profile tomiyama \
    --query "apps[].[name,appId,defaultDomain]" --output table
  aws amplify start-job --app-id <appid> --branch-name main --job-type RELEASE --region us-east-2 --profile tomiyama
  aws amplify list-jobs --app-id <appid> --branch-name main --region us-east-2 --profile tomiyama \
    --query "jobSummaries[].[jobId,jobType,status,commitId,startTime]" --output table
  ```

  Segundo a documentação do Amplify Hosting (API `StartJob`), o `RELEASE` roda um build com a última mudança da branch, ou seja, a ponta do `main`. O job pode aparecer na lista com o commit `HEAD`, como no exemplo do `get-job` da documentação ("Troubleshooting SSR"). O `list-jobs` é paginado: com `--output table`, a AWS CLI junta as páginas antes de aplicar o `--query`; com `--output text`, aplicaria o `--query` a cada página.

- **A versão que vai para o prod.** O dev publica sempre a ponta do `main`, e não um commit escolhido (veja "Por que a branch `prod`", no começo). Para conferir no dev o mesmo commit que vai para o prod, publique enquanto ele é a ponta do `main` (`git fetch origin` e `git rev-parse origin/main`). Se o `main` já andou, leve para o prod a ponta nova, depois de conferida no dev.

## App do prod

Esta parte diz só o que muda no prod; os passos estão na parte do dev, citados em cada item. **Todo comando do prod está escrito aqui por inteiro, com `--region us-east-2 --profile tomiyama-prod`.** Não copie um comando da parte do dev trocando só o que parece mudar: com o perfil `tomiyama`, ele age no projeto do dev. A ordem com o backend do prod está em [`backend/README.md`, "Ordem com o front do prod"](../backend/README.md#ordem-com-o-front-do-prod): criar a branch `prod`, criar o app para saber o domínio, criar a stack de CD do prod com esse domínio, rodar a esteira, ler as saídas da `tomiyama-prod`, e só então configurar as variáveis e publicar. Nada daqui roda sem o ok do responsável.

**Os blocos de comando desta parte são de bash:** no Windows, rode-os no Git Bash; no Linux e no macOS, no `bash`. No PowerShell, vários deles dão erro de sintaxe, entre eles os de mover a branch, publicar e voltar uma versão.

### Antes de começar

1. **O projeto do prod pronto.** Siga antes [`backend/README.md`, "Preparar o projeto do prod"](../backend/README.md#preparar-o-projeto-do-prod): o projeto criado, a região us-east-2 conferida e o login da CLI com o perfil `tomiyama-prod`.
2. **O console no projeto certo.** Antes de criar o app, confira no console, no canto de cima, a conta em que você entrou. Ela tem de ser a mesma que este comando mostra; se for a do dev, troque de projeto antes de seguir. Não anote o número em nenhum arquivo do repositório.

   ```bash
   aws sts get-caller-identity --region us-east-2 --profile tomiyama-prod --query Account --output text
   ```

### A branch `prod`

A branch `prod` do GitHub existe só para o Amplify do prod: a ponta dela é a versão do front que está no prod, ou a que está sendo publicada.

- Ela só recebe commits da linha principal do `main` que já subiram no backend do prod. Há duas exceções: a criação, abaixo, em que nada é publicado, e o commit que só mexe no front, que não muda o backend (veja "Versões seguintes").
- Não faça commit direto nela, não abra PR para ela e não a apague.
- Mover a branch não publica nada, porque o build automático fica desligado. Quem publica é o `start-job` de "Publicar".

Este bloco põe a branch num commit, e a cria se ela ainda não existe. Rode-o na raiz do repositório, com o SHA completo, de 40 caracteres:

```bash
SHA="<sha completo>"
git fetch origin
if git rev-list --first-parent origin/main | grep -qxF "$SHA"; then
  git push origin "$SHA:refs/heads/prod"
else
  echo "Esse commit não está na linha principal do main: a branch prod não mudou."
fi
git ls-remote origin refs/heads/prod
```

A última linha mostra onde a branch está no GitHub: tem de ser o SHA pedido. O `git push` sem força só anda para a frente. Se ele recusar com `non-fast-forward`, o commit é anterior ao que está na branch: não force aqui; veja "Voltar uma versão".

**Na primeira vez,** crie a branch antes do app, porque o console do Amplify só oferece as branches que existem. Use o commit que você vai levar na primeira execução da esteira do prod.

### Criar o app

No projeto do prod, no console do Amplify, na região us-east-2, siga os passos 2 a 4 do dev: GitHub só no repositório `FilipeJRodrigues/tomiyama-exams` (**Only select repositories**; se o app do Amplify já aparecer instalado no GitHub por causa do dev, não amplie o acesso), a branch `prod` (e não a `main`, a do dev), o monorepo com a pasta `frontend`, o `amplify.yml` da raiz e, desmarcadas, as opções do backend do Amplify Gen2 e da senha.

- **Amplify Hosting, como o do dev.** A documentação da AWS hoje separa o Amplify Hosting, o serviço do app do dev e deste guia (branches e builds, a API `StartJob` e afins), do "novo AWS Amplify" (Gen 3, com ambientes `preview` e `production` e outra CLI). Se o console oferecer o novo Amplify ao criar o app, escolha o Amplify Hosting. Não conferimos como o console mostra essa escolha.
- **Sem variáveis por enquanto.** Pule o passo 5 do dev: os valores só existem depois do deploy do backend do prod (veja "Variáveis", abaixo).
- **O primeiro build para de propósito.** Ao salvar (**Save and deploy**), o Amplify dispara um build da branch `prod`. No `amplify.yml`, a fase `preBuild` roda `node scripts/check-deploy-env.ts` antes do `npm ci` e do `npm run build`; sem as variáveis, o script lista as 4 que faltam e termina com código de saída 1. O log do build mostra "Build de produção interrompido: a configuração do site não está pronta para publicar.", uma linha por variável e o aviso de que, no app do prod, o primeiro build para ali de propósito. É o esperado neste momento: o build não chega ao `npm run build`, e o esperado é que nada seja publicado.

### Desligar o build automático

Logo depois de criar o app, antes de criar as variáveis. Sem as variáveis, todo build para na conferência, como o primeiro; com elas, mover a branch `prod` já publicaria o site, sem a conferência de "Publicar".

- **Console:** em **App settings → Branch settings**, na seção **Branches**, escolha a branch `prod` e depois **Actions → Disable auto build** (caminho da documentação do Amplify Hosting, "Turning off automatic builds on every commit"; no console em português os nomes mudam).
- **CLI:** o `<appid>` aparece em **Overview** ou na lista do primeiro comando. O segundo desliga o build automático da branch `prod` (opção `--no-enable-auto-build`, campo `enableAutoBuild` da API `UpdateBranch`), e o terceiro confere:

  ```bash
  aws amplify list-apps --region us-east-2 --profile tomiyama-prod \
    --query "apps[].[name,appId,defaultDomain]" --output table
  aws amplify update-branch --app-id <appid> --branch-name prod --no-enable-auto-build \
    --region us-east-2 --profile tomiyama-prod --query branch.enableAutoBuild --output json
  aws amplify get-branch --app-id <appid> --branch-name prod \
    --region us-east-2 --profile tomiyama-prod --query branch.enableAutoBuild --output json
  ```

  Os dois últimos têm de mostrar `false`. Antes de cada publicação, rode de novo o `get-branch`.

**Nunca ligue o build automático no prod, nem aponte o app do prod para outra branch ou conecte outra branch a ele, nem a `main`.** Só a branch `prod` é publicada, e só pelo `start-job` de "Publicar".

### O domínio

O domínio do app é `https://prod.<appid>.amplifyapp.com` e aparece em **Overview**: o começo é o nome da branch, `prod`, e não `main` como no dev. No `list-apps` acima, o `defaultDomain` traz o `<appid>.amplifyapp.com`, e o domínio da branch é `https://prod.` seguido dele. Ele vai no `AllowedOrigin` do arquivo de parâmetros da stack de CD do prod, `~/tomiyama-cd-prod.json` (veja [`backend/README.md`, "Criar a stack de CD do prod"](../backend/README.md#criar-a-stack-de-cd-do-prod)), sozinho, sem barra no fim e sem `localhost`.

Daqui, o caminho segue no backend: "Criar a stack de CD do prod", a conexão com o GitHub e [`backend/README.md`, "Primeira execução no prod"](../backend/README.md#primeira-execução-no-prod) até o fim, e depois [`backend/README.md`, "Depois do primeiro deploy do prod"](../backend/README.md#depois-do-primeiro-deploy-do-prod), cujo item 2 confere a API e o CORS com este domínio. Volte para cá para as variáveis.

### Reescrita

A mesma regra do dev, no app do prod: siga o passo 7 do dev, em **Hosting → Rewrites and redirects**. Pode ser feito logo depois de criar o app. Para conferir:

```bash
aws amplify get-app --app-id <appid> --region us-east-2 --profile tomiyama-prod --query app.customRules --output json
```

Tem de vir uma regra só, com o mesmo `source`, o `target` `/index.html` e o `status` `200` do JSON do passo 7.

### Variáveis

Depois do deploy do backend do prod, crie as 4 variáveis da tabela do passo 5 do dev, em **Hosting → Environment variables** do app do prod, com as saídas da `tomiyama-prod`:

```bash
aws cloudformation describe-stacks --stack-name tomiyama-prod --region us-east-2 --profile tomiyama-prod \
  --query "Stacks[0].Outputs[].[OutputKey,OutputValue]" --output table
```

Use exatamente `false` em `VITE_USE_MOCKS`: `FALSE` passa na conferência do build, mas deixa o código simulado no site (veja o passo 5 do dev; o card #244 trata desse caso). Para conferir as variáveis do app (não são segredos, mas não as cole em issue nem em commit):

```bash
aws amplify get-app --app-id <appid> --region us-east-2 --profile tomiyama-prod --query app.environmentVariables --output json
```

Têm de aparecer as 4 da tabela e o `AMPLIFY_MONOREPO_APP_ROOT` com `frontend`. Se mudar alguma depois, publique de novo o commit que está no prod (veja "Publicar"): o Vite grava os valores no site durante o build.

### Publicar

Publique sempre o **mesmo commit** que acabou de subir no backend do prod pela esteira, depois que a execução terminou bem (veja "Primeira execução no prod" e "Deploys seguintes no prod", no backend): o SHA completo, de 40 caracteres, que você passou ao `start-pipeline-execution` do prod. Num commit que só mexe no front, a execução não termina bem, e isso é o esperado: veja antes "Versões seguintes".

**Os blocos usados aqui são de bash:** no Windows, rode-os no Git Bash, não no PowerShell.

1. Confira, com o `get-branch` de "Desligar o build automático", que ele continua `false`.
2. Ponha a branch `prod` nesse commit, com o bloco de "A branch `prod`".
3. Rode o bloco abaixo, na raiz do repositório. Ele só começa o job se a branch `prod`, no GitHub, estiver no commit pedido. Os blocos de "Acompanhar o build" e de "Conferir o commit publicado" usam o `APP_ID`, o `SHA` e o `JOB_ID` daqui, então rode todos no mesmo terminal:

```bash
APP_ID="<appid>"
SHA="<sha completo>"
JOB_ID=
REMOTE=$(git ls-remote origin refs/heads/prod | cut -f1)
if [ -n "$SHA" ] && [ "$REMOTE" = "$SHA" ]; then
  JOB_ID=$(
    aws amplify start-job --app-id "$APP_ID" --branch-name prod --job-type RELEASE \
      --region us-east-2 --profile tomiyama-prod --query jobSummary.jobId --output text
  )
  JOB_ID=${JOB_ID//$'\r'/}
  echo "job: $JOB_ID"
else
  echo "A branch prod está em ${REMOTE:-nenhum commit}, e não em ${SHA:-um SHA informado}: nada foi publicado."
fi
```

A linha que tira o `\r` garante o número do job mesmo que a AWS CLI do Windows devolva `\r\n` (como no backend). Se o `start-job` der erro, o job não começou: leia a mensagem e avise o responsável. Não mova a branch `prod` enquanto o build roda. Para publicar de novo o mesmo commit (depois de mudar uma variável, por exemplo), pule o passo 2 e não use o **Redeploy this version** do console: a documentação do `RETRY` não diz qual commit ele constrói.

**Acompanhar o build.** O `get-job` faz uma chamada só (não é paginado), então o `--output text` é seguro. O laço mostra o status a cada 30 segundos e para em `SUCCEED`, `FAILED` ou `CANCELLED` (os status do job no modelo da API são `CREATED`, `PENDING`, `PROVISIONING`, `RUNNING`, `FAILED`, `SUCCEED`, `CANCELLING` e `CANCELLED`), ou se o comando falhar (status vazio, com o erro da AWS CLI acima):

```bash
while :; do
  STATUS=$(
    aws amplify get-job --app-id "$APP_ID" --branch-name prod --job-id "$JOB_ID" \
      --region us-east-2 --profile tomiyama-prod --query job.summary.status --output text
  )
  STATUS=${STATUS//$'\r'/}
  echo "$(date +%H:%M:%S) ${STATUS:-erro ao ler o status}"
  case "$STATUS" in SUCCEED | FAILED | CANCELLED | "") break ;; esac
  sleep 30
done
aws amplify get-job --app-id "$APP_ID" --branch-name prod --job-id "$JOB_ID" \
  --region us-east-2 --profile tomiyama-prod --query "job.steps[].[stepName,status]" --output table
```

No console: app do prod → branch `prod` → o build em andamento, com o log de cada passo. Com `FAILED`, leia o log do passo `BUILD`; o esperado é que o site continue na versão anterior.

### Conferir o commit publicado

```bash
aws amplify get-job --app-id "$APP_ID" --branch-name prod --job-id "$JOB_ID" \
  --region us-east-2 --profile tomiyama-prod --query "job.summary.[status,jobType,commitId]" --output text
```

Tem de vir `SUCCEED` e `RELEASE`. O `commitId` pode vir como o SHA ou como `HEAD` (veja "Publicar no dev"); se vier outro SHA, trate como no último parágrafo desta seção. A prova do commit está no log do passo `BUILD`, no começo, onde o repositório é clonado. O `logUrl` do passo é um endereço temporário do log (documentação do Amplify Hosting, "Troubleshooting SSR"); não o cole em issue nem em chat.

```bash
LOG_URL=$(
  aws amplify get-job --app-id "$APP_ID" --branch-name prod --job-id "$JOB_ID" \
    --region us-east-2 --profile tomiyama-prod --query "job.steps[?stepName=='BUILD'] | [0].logUrl" --output text
)
LOG_URL=${LOG_URL//$'\r'/}
curl -s "$LOG_URL" | grep -n -F "${SHA:0:7}"
```

O esperado é que a parte do clone mostre o git indo para esse commit; o texto exato que o Amplify escreve ali não foi conferido. No console, a página do build mostra o mesmo log. Se o log não mostrar o SHA pedido, ou mostrar outro commit no clone, não conte essa publicação como a do commit pedido e avise o responsável antes de publicar de novo.

Para ver os builds da branch (na volta de uma versão, por exemplo), use a lista. O `list-jobs` é paginado: com `--output table`, a AWS CLI junta as páginas antes de aplicar o `--query`; com `--output text`, aplicaria o `--query` a cada página. A ordem das linhas não está na documentação: o `startTime` diz qual é o mais recente.

```bash
aws amplify list-jobs --app-id <appid> --branch-name prod --region us-east-2 --profile tomiyama-prod \
  --query "jobSummaries[].[jobId,jobType,status,commitId,startTime]" --output table
```

### Teste rápido

Nada disto foi visto ainda no prod; os resultados abaixo são os esperados.

```bash
SITE="https://prod.<appid>.amplifyapp.com"
curl -s -o /dev/null -w "%{http_code}\n" "$SITE/"
curl -s -o /dev/null -w "%{http_code}\n" "$SITE/alunos"
curl -s -o /dev/null -w "%{http_code}\n" "$SITE/mockServiceWorker.js"
```

- **O site abre:** `200` nos dois primeiros. O `/alunos` não tem extensão de arquivo e cai no `index.html` pela regra de reescrita.
- **Sem o `mockServiceWorker.js`:** o build do prod não o publica (`VITE_USE_MOCKS=false`), e a regra de reescrita não troca um `.js` pelo `index.html`, então o esperado é `404`. Se vier `200`, pare: ou o arquivo foi publicado (confira se `VITE_USE_MOCKS` é exatamente `false`), ou a regra de reescrita está diferente da do passo 7.
- **O examinador inicial entra:** no site, em `/entrar`, entre com o e-mail do examinador inicial (o `AdminEmail` do prod) e a senha temporária que chegou por e-mail; o site pede uma senha nova. A senha temporária vale 7 dias; para pedir outra, veja o item 1 de "Depois do primeiro deploy do prod", no backend.
- **As telas carregam dados da API:** abra a tela de faixas (`/faixas`); a lista de faixas carregadas no deploy tem de aparecer. Se aparecer o erro com "Tentar de novo", veja no console do navegador se há erro de CORS: o `AllowedOrigin` da stack tem de ser o domínio deste app (item 2 de "Depois do primeiro deploy do prod", no backend).

### Versões seguintes

Cada versão segue esta ordem, com o mesmo commit da linha principal do `main`:

1. **Primeiro no dev:** o backend pela esteira do dev ([`backend/README.md`, "Rodar escolhendo o commit"](../backend/README.md#rodar-escolhendo-o-commit)) e o front do dev publicado enquanto esse commit é a ponta do `main` ("Publicar no dev") e conferido.
2. **Depois, o backend do prod**, pela esteira do prod ([`backend/README.md`, "Deploys seguintes no prod"](../backend/README.md#deploys-seguintes-no-prod)).
3. **Só então, o front do prod:** a branch `prod` vai para o mesmo commit, e o job publica ("Publicar"), conferido como acima.

Um commit só de front também passa pela esteira do prod, antes do front: o change set dele não tem mudanças, e nada muda na stack (veja [`backend/README.md`, "Quando não há mudanças"](../backend/README.md#quando-não-há-mudanças)). Por isso, a execução não termina bem: ou ela falha no change set, ou para na aprovação, que você rejeita. Antes de publicar o front com esse commit, confirme duas coisas, como em [`backend/README.md`, "Deploys seguintes no prod"](../backend/README.md#deploys-seguintes-no-prod): o `Build` da esteira do prod passou nessa execução, e o motivo é só a falta de mudanças no change set dessa mesma execução, não no de uma anterior. Se o `Build` falhou, ou com qualquer outro motivo, não publique.

### Voltar uma versão

- **Só o front:** ponha a branch `prod` de volta no commit anterior, o último que estava bem no prod: no `list-jobs`, o último `SUCCEED` antes do problema (se o `commitId` dele for `HEAD`, o SHA está no log daquele build). Antes, confira com o `get-branch` de "Desligar o build automático" que ele continua `false`. O commit que está hoje na branch, para o `OLD`, sai com `git ls-remote origin refs/heads/prod`. Voltar a branch exige um push forçado, e este é o único caso em que ele é usado. O `--force-with-lease` só deixa a branch voltar se ela ainda estiver no commit que você informou em `OLD`:

  ```bash
  OLD="<sha completo que está na branch prod>"
  SHA="<sha completo da versão anterior>"
  git fetch origin
  if git rev-list --first-parent origin/main | grep -qxF "$SHA"; then
    git push --force-with-lease="refs/heads/prod:$OLD" origin "$SHA:refs/heads/prod"
  else
    echo "Esse commit não está na linha principal do main: a branch prod não mudou."
  fi
  git ls-remote origin refs/heads/prod
  ```

  Depois publique com o passo 3 de "Publicar" e confira o build e o commit como acima. A versão seguinte volta a andar para a frente, sem força.

- **O backend também:** a volta do backend é um PR de `git revert` no `main` (veja [`backend/README.md`, "Voltar para um commit anterior ao #179"](../backend/README.md#voltar-para-um-commit-anterior-ao-179)), e a ordem se inverte, para o front nunca ficar mais novo que o backend: primeiro o front do prod volta para o commit anterior, como no item acima; depois o commit do revert segue "Versões seguintes", e no fim o front do prod é publicado com ele. Os detalhes do backend estão no `backend/README.md`; na dúvida, pare e fale com o responsável.
