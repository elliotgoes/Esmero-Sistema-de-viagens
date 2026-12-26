# Política de Segurança

## Reportando vulnerabilidades

Se você identificar uma vulnerabilidade de segurança neste projeto, **não abra uma issue pública**.

Entre em contato diretamente com o mantenedor pelo perfil do GitHub ([@elliotgoes](https://github.com/elliotgoes)) ou utilize a aba **Security → Advisories** do repositório, quando habilitada, incluindo:

- Descrição objetiva do problema e impacto potencial;
- Passos para reprodução ou prova de conceito;
- Versão do Node.js e ambiente utilizado.

## Boas práticas de implantação

- Em produção (`NODE_ENV=production`), configure `APP_JWT_SECRET` e `APP_ENC_KEY` com chaves independentes de pelo menos 32 bytes aleatórios (64 caracteres hexadecimais).
- Mantenha `APP_ALLOW_DEMO_SEED=false` em qualquer ambiente acessível pela rede.
- Armazene as chaves de criptografia separadamente dos arquivos do banco SQLite e dos backups.
- Restrinja `ALLOWED_ORIGINS` apenas aos domínios autorizados quando houver acesso entre origens.
