"""Ligar o SES pelo guia deixava o site indicando o remetente antigo do código.

Erro: a tela "Recuperar senha" do front diz que o código vem de
``no-reply@verificationemail.com`` (texto fixo, do envio padrão do Cognito). A seção
"E-mails do prod pelo Amazon SES" do README troca o remetente do prod e manda abrir o
cadastro sem falar dessa tela: quem recupera a senha procura, inclusive no spam, um
endereço que não envia mais, e desconfia do e-mail verdadeiro.

Esperado: enquanto o front tiver o remetente fixo, a seção manda ajustar o texto da tela
(citando ``ForgotPasswordPage``) antes do passo que abre o cadastro. Se o front deixar de
fixar o endereço, o aviso não é necessário.
Issue: #246
"""

import test_readme_prod_deploy as prod
from test_cd_pipeline_template import APP_TEMPLATE

PAGE = APP_TEMPLATE.parents[1] / "frontend/src/features/auth/ForgotPasswordPage.tsx"
DEFAULT_SENDER = "no-reply@verificationemail.com"
OPENING = "Só então abra o cadastro aos responsáveis"


def test_readme_ses_tells_to_update_the_sender_shown_by_the_site() -> None:
    section = prod._flat(prod._subsection("E-mails do prod pelo Amazon SES"))
    assert OPENING in section

    if DEFAULT_SENDER in PAGE.read_text(encoding="utf-8"):
        assert "ForgotPasswordPage" in section.split(OPENING)[0], (
            "o site indica o remetente antigo, e o guia do SES não manda ajustar a tela"
        )
