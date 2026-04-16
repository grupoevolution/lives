# Live Sales Tracker

Rastreador de vendas de lives em tempo real — TikTok, Instagram e YouTube.

## Configuração dos Produtos

Antes de subir, edite o arquivo `server.js` e substitua os IDs dos produtos:

```js
const PRODUCT_MAP = {
  'SEU_ID_PRODUTO_TIKTOK':    { platform: 'tiktok',     isOrderBump: false },
  'SEU_ID_PRODUTO_INSTAGRAM': { platform: 'instagram',  isOrderBump: false },
  'SEU_ID_PRODUTO_YOUTUBE':   { platform: 'youtube',    isOrderBump: false },
  'SEU_ID_ORDERBUMP_1':       { platform: null,         isOrderBump: true  },
  'SEU_ID_ORDERBUMP_2':       { platform: null,         isOrderBump: true  },
};
```

Os IDs ficam na Kiwify em: **Produtos → Seu Produto → Integrações → ID do Produto**

## Subindo no EasyPanel

1. Suba o projeto para um repositório GitHub
2. No EasyPanel, crie um novo app do tipo **Dockerfile**
3. Aponte para o repositório
4. Defina a porta **3000**
5. Monte o volume `/app/data` para persistir o banco

## Webhook na Kiwify

Na Kiwify, vá em **Configurações → Webhooks** e adicione:

```
URL: https://seu-dominio.com/webhook/kiwify
Evento: order_approved
```

## Dashboard

Acesse: `https://seu-dominio.com`

O dashboard atualiza automaticamente a cada 30 segundos.

## Lógica de Detecção de Lives

- Cada venda chega com o ID do produto (TikTok, Instagram ou YouTube)
- Se a última venda daquela plataforma foi há **menos de 30 minutos**, ela pertence à mesma sessão de live
- Se passou mais de 30 minutos → nova sessão é criada automaticamente
- Order bumps são associados à plataforma da compra principal do mesmo cliente (últimos 10 min)
