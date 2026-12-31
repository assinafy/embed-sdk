# Assinafy Embed SDK

*Português · [Read in English](README.en.md)*

Mostre a tela de assinatura da Assinafy dentro do seu próprio app, em um iframe, sem que o signatário saia do seu produto. O SDK monta o iframe, faz a verificação de segurança com a Assinafy, ajusta a altura ao conteúdo e avisa sua página com eventos tipados quando o signatário assina, recusa ou quando algo dá errado.

## Como funciona

1. Seu **backend** pede à API da Assinafy uma URL de sessão de uso único, válida por 5 minutos.
2. Seu **frontend** recebe só essa URL e a entrega ao SDK, que exibe a assinatura em um iframe.
3. O SDK avisa sua página com eventos: `ready`, `signed`, `declined`, `resize` e `error`.
4. Seu **backend** confirma o resultado consultando o documento ou processando um webhook verificado antes de liberar o acesso.

A chave de API nunca vai para o navegador. O pacote cuida do iframe; seu backend gerencia documentos, atribuições, envelopes, contratos e notificações. Veja [requisições e respostas do backend](docs/backend.md).

## Antes de começar

- Seu plano precisa incluir o recurso **Embed**. Sem ele, as chamadas abaixo respondem `403` com o código `PlanRestricted`. Confira em `GET /v1/accounts/{accountId}?expand=signing_features` (`Embed: true`) e fale com o seu gerente de conta para habilitá-lo.
- Use uma **chave de API** ou bearer token de usuário no backend. Para gerar sessões, ela deve ser de um proprietário ou organizador da conta. **Tokens de aplicações OAuth não podem gerenciar origens nem gerar sessões Embed**, mesmo com `documents:write`. Veja [autenticação](docs/backend.md#authentication).
- A referência completa da API está no [guia de assinatura incorporada](https://api.assinafy.com.br/v1/docs#tag/embedded-signing-guide).

## Passo 1: registre as origens do seu site

Faça isso uma vez para cada origem. A Assinafy só exibe a assinatura dentro de páginas cuja origem esteja registrada:

```bash
curl -X POST "https://api.assinafy.com.br/v1/accounts/{accountId}/embed-origins" \
  -H "X-Api-Key: $ASSINAFY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"origin": "https://app.example.com"}'
```

- A origem é exatamente `https://host[:porta]`, sem caminho, query ou curinga. `http` só é aceito para `localhost` e `127.0.0.1`, para o desenvolvimento local.
- São até 10 origens por conta. Use `GET` no mesmo caminho para listá-las, e `PUT` ou `DELETE` em `/embed-origins/{originId}` para alterá-las ou removê-las.

## Passo 2: marque o signatário como incorporado

Envie o PDF com `POST /v1/accounts/{accountId}/documents` (multipart `file`) e crie ou selecione um signatário em `/v1/accounts/{accountId}/signers`. Para um documento avulso, use `POST /v1/documents/{documentId}/assignments` e marque com `"embedded": true` cada signatário que vai assinar dentro do seu app:

```json
{
  "method": "virtual",
  "signers": [
    {
      "id": "{signerId}",
      "verification_method": "Email",
      "notification_methods": ["Email"],
      "embedded": true
    }
  ]
}
```

- Signatários incorporados usam `Email` + `["Email"]` ou `Whatsapp` + `["Whatsapp"]`, com um único canal. `DigitalCertificate` e `IdDocumentFaceMatchBasic` não são métodos incorporados. Atribuições `virtual` e `collect` são suportadas; veja [payloads e requisitos](docs/backend.md). Eles recebem o convite normal, com o código de 6 dígitos que digitam dentro do iframe. A assinatura só no seu app, sem convite (`Bypass`), é habilitada por conta (`signing_features.VerificationBypass`); nesse caso, seu app é quem identifica o signatário.
- O convite também funciona sozinho: se o signatário concluir por ele, fora do seu app, um iframe aberto recebe `signed` com `via: "external"`.
- Em `signing_urls`, um signatário incorporado aparece com `"url": null`. Guarde o ID da atribuição em `data.id` para o passo 3. Para um envelope, leia `data.assignment.id` em `GET /v1/documents/{documentId}`.
- Se a criação retornar `429 FreePlanEmailLimit`, aguarde o intervalo de `Retry-After` antes de tentar novamente. Nenhuma atribuição ou envelope foi criado.

Para um [envelope com vários documentos](docs/backend.md#envelopes), aguarde `metadata_ready` em cada PDF. Crie o envelope com `POST /v1/accounts/{accountId}/envelopes` e uma `Idempotency-Key` única. Essa operação cria cada atribuição. Para [acompanhar os termos do contrato](docs/backend.md#contracts), use `PUT /v1/accounts/{accountId}/documents/{documentId}/contract` no documento correspondente. Confira as aprovações necessárias e a etapa de assinatura ativa antes de solicitar a sessão.

## Passo 3: gere uma sessão no backend a cada exibição

Sempre que o signatário chegar à etapa de assinatura no seu app, seu backend gera uma nova URL de sessão e devolve **só a URL** ao navegador:

```ts
// Backend (Node.js 26 LTS). A chave de API fica só aqui.
export async function criarSessaoDeAssinatura(documentId: string, assignmentId: string, signerId: string) {
  const response = await fetch(
    `https://api.assinafy.com.br/v1/documents/${documentId}/assignments/${assignmentId}/signers/${signerId}/embed-sessions`,
    { method: "POST", signal: AbortSignal.timeout(15_000), headers: { "X-Api-Key": process.env.ASSINAFY_API_KEY! } },
  );
  if (!response.ok) throw new Error(`A Assinafy respondeu ${response.status}`);
  const { data } = await response.json();
  if (typeof data?.url !== "string" || !data.url) throw new Error("URL de assinatura ausente");
  return { url: data.url }; // de uso único, válida por 5 minutos (data.expires_at)
}
```

Exponha essa função por uma rota autenticada do seu app, por exemplo `POST /api/signing-session`. Obtenha os IDs no servidor e verifique se o usuário autenticado pode assinar esse documento como esse signatário. Retorne o objeto JSON `{ "url": "..." }` com `Cache-Control: no-store`.

- Cada URL funciona **uma única vez** e expira em **5 minutos**. Gere uma nova sempre que exibir o iframe, inclusive depois de recarregar a página. Nunca a guarde nem a reutilize.
- O limite é de 30 sessões por hora para cada signatário de uma atribuição.

Se a API recusar:

| Status | Código | O que fazer |
|---|---|---|
| `400` | `embed_not_enabled_for_signer` | Marque o signatário com `"embedded": true` (passo 2) |
| `403` | `PlanRestricted` | Peça a habilitação do recurso Embed |
| `403` | | Use a chave ou o token de um proprietário ou organizador da conta. Tokens OAuth não são aceitos |
| `404` | | Confira os IDs do documento, da atribuição e do signatário |
| `409` | `already_signed` | O signatário já assinou: mostre o estado final |
| `409` | `document_not_ready` | O documento ainda está sendo processado: tente de novo em alguns segundos |
| `409` | `document_unavailable` | O documento não pode mais ser assinado, ou ainda não é a vez desse signatário (assinatura sequencial) |
| `409` | `embed_origins_missing` | Registre uma origem (passo 1) |
| `429` | | Sessões demais para esse signatário, ou requisições demais: aguarde os segundos de `Retry-After` |

## Passo 4: exiba a assinatura no navegador

```bash
npm install @assinafy/embed-sdk
```

```ts
import { create } from "@assinafy/embed-sdk";

// Peça ao SEU backend uma URL nova (passo 3).
const response = await fetch("/api/signing-session", { method: "POST" });
if (!response.ok) throw new Error(`Session: HTTP ${response.status}`);
const { url } = await response.json();

const signing = create({ sessionUrl: url });

signing.on("ready", () => {
  // O iframe verificou sua origem.
});
signing.on("signed", ({ document_id }) => {
  signing.destroy();
  atualizarStatusDoDocumento(document_id); // consulte o resultado confirmado pelo backend (passo 5)
});
signing.on("declined", ({ document_id }) => {
  signing.destroy();
  atualizarStatusDoDocumento(document_id);
});
signing.on("error", ({ code, message }) => {
  signing.destroy();
  tratarErro(code, message); // veja "Erros e o que fazer"
});

signing.mount("#assinatura"); // seletor CSS ou elemento HTML
```

O SDK cria dentro do elemento um iframe com 100% de largura, que começa com 600 px de altura e acompanha a altura do conteúdo (mínimo de 200 px). Chame `destroy()` quando o fluxo terminar ou quando o usuário sair da tela: ele remove o iframe, os listeners e os timers.

**Passo 5: confirme o resultado no backend.** Os eventos do navegador são sinais para a interface. O signatário pode fechar a aba, perder a conexão ou concluir pelo convite. Em `atualizarStatusDoDocumento`, peça ao backend que confirme a atribuição, o signatário e o status de cada documento esperado. [Confira a conclusão](docs/backend.md#confirm-completion) antes de mostrar sucesso ou liberar o acesso.

## Eventos

| Evento | Payload | Quando |
|---|---|---|
| `ready` | `{ document_id, signer_id }` | O iframe verificou sua origem. O carregamento do documento pode continuar. Dispara de novo se o iframe recarregar |
| `signed` | `{ document_id, signer_id, via, document_ids? }` | O iframe informa a conclusão diretamente (`"embed"`) ou a detecta ao consultar o status (`"external"`). `document_ids` só vem em sessões de envelope |
| `declined` | `{ document_id, signer_id, via, document_ids? }` | O signatário recusou, ou outra pessoa recusou o documento |
| `resize` | `{ height }` | A altura do conteúdo mudou. O SDK já ajusta o iframe |
| `error` | `{ code, message }` | Algo impediu a assinatura. Veja abaixo |

`signed` e `declined` chegam uma única vez por documento, mesmo que o iframe os reenvie depois de recarregar.

## Erros e o que fazer

Erros são finais: chame `destroy()` e, se fizer sentido, comece de novo com uma nova sessão.

| `code` | Significado | O que fazer |
|---|---|---|
| `session_expired` | A URL expirou ou já foi usada, ou o e-mail ou telefone do signatário mudou | Gere uma nova sessão (passo 3) e crie uma nova instância |
| `origin_not_allowed` | A origem da página não está registrada | Registre a origem exata, com a porta, se houver (passo 1) |
| `already_signed` | O signatário já assinou | Mostre o estado final |
| `document_unavailable` | O documento foi cancelado, recusado, expirou ou ainda não está pronto, ou houve falha na troca da sessão | Verifique o status do documento e a conexão antes de pedir uma nova sessão |
| `not_embedded` | O signatário não está marcado como incorporado | Ajuste a atribuição (passo 2) |
| `access_closed` | O acesso do signatário foi encerrado | Consulte o documento no backend |
| `handshake_timeout` | O iframe não respondeu em 12,5 segundos após carregar (emitido pelo SDK) | Verifique a conexão e se algo bloqueia o iframe, e tente de novo com uma nova sessão |

Use `code` para decidir o que fazer. `message` é um texto descritivo e pode vir vazio. Novos códigos podem surgir: trate os desconhecidos como um erro genérico.

## Frameworks e mobile

Veja os [exemplos de React, Next.js e WebView](docs/frameworks.md). Cada montagem deve obter uma sessão nova; remova a instância na limpeza.

## HTML puro (CDN)

```html
<div id="assinatura"></div>
<script
  src="https://cdn.jsdelivr.net/npm/@assinafy/embed-sdk@1.1.8/dist/index.global.js"
  integrity="sha384-CEIJtxUZKpotFs7ojdjYUSBMRoKIPFkXUIdMO4TxZ6FPwFPXW64aqujKzz4ws9y+"
  crossorigin="anonymous"
></script>
```

Use `Assinafy.create({ sessionUrl: url })` com os mesmos handlers do exemplo acima. `integrity` verifica o arquivo publicado.

## Bom saber

- **Código de 6 dígitos:** chega no convite (e-mail ou WhatsApp), não no iframe, e o iframe não tem botão de reenvio. Para reenviar, chame do backend `PUT /v1/documents/{documentId}/assignments/{assignmentId}/signers/{signerId}/resend`. O mesmo código é reenviado, e um iframe aberto continua funcionando.
- **Mudança de e-mail ou telefone:** alterar o contato do signatário antes da verificação gera um novo código, que só é enviado quando você chama o endpoint de reenvio acima. O iframe aberto recebe `session_expired`, e você gera uma nova sessão.
- **Recarregar o iframe:** o SDK refaz a verificação sozinho, e `ready` dispara de novo.
- **Envelopes:** gere a sessão em qualquer documento pendente do signatário. A lista de documentos pendentes carrega após `ready`. Com `Bypass`, o iframe pode permanecer na tela de preparação. `signed` (ou `declined`) chega quando não resta nenhum, e `document_ids`, quando presente, lista os documentos concluídos na última etapa. Confirme cada documento no backend.
- **Contratos:** o acompanhamento do contrato é metadado do documento no backend e usa a mesma sessão. Veja [envelopes e contratos](docs/backend.md).
- **URL de sessão:** o SDK obtém a origem esperada da URL. Aceite a URL somente do seu backend autenticado.
- **Segurança:** o SDK só aceita mensagens vindas do próprio iframe e da origem da Assinafy, e recusa URLs de sessão que não sejam HTTPS.

## Referência

**`create({ sessionUrl })`** retorna uma instância `Signing` para uma URL de sessão. Lança `TypeError` se a URL não for HTTPS absoluta ou se tiver credenciais.

**`signing.on(evento, handler)`** registra um handler, e você pode registrar vários por evento. Se um handler lançar um erro, os outros continuam sendo chamados, e o erro é relançado de forma assíncrona para o seu monitoramento capturá-lo.

**`signing.mount(alvo)`** retorna `void` e insere o iframe em um seletor CSS ou `HTMLElement`, uma vez por instância. Se a inserção falhar, o SDK remove o iframe, os listeners e os timers. Use uma nova sessão se o iframe começou a carregar.

**`signing.destroy()`** remove o iframe, os listeners, os timers e os handlers. Pode ser chamado mais de uma vez. Uma instância destruída não pode ser reutilizada.

Tipos exportados: `Signing`, `CreateOptions`, `SigningEventName`, `SigningEventPayloads`, `AssinafyErrorCode` e `SigningVia`. O pacote traz ESM, um bundle para navegador que expõe `window.Assinafy` e as declarações TypeScript.

[Referência do SDK](docs/sdk.md) · [Contribuindo](CONTRIBUTING.md) · [MIT](LICENSE)
